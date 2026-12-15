# channel-organ（通道器官）

`memory-core` 生态的通道器官（Node.js 22+ 原生 ESM，**零外部运行时依赖**）：负责多端 IM 接入（**QQ 官方开放平台 API v2** + **微信 iLink Bot**）、持久化挂载本机 AI 客户端会话（**DSH / Codex / WorkBuddy / Qoder**）以及 **多模型自主讨论室**，仅通过公开 HTTP 契约对接 `memory-core`（`:3737/api/v1/organ/*`）。

- 仓库地址：`https://github.com/Hatsuki009/channel-organ`

---

## 核心特性

1. **多端 IM 接入（官方优先 + 风险明示）**
   - **`qq-official`（QQ 官方 API v2）**：✅ 100% 官方接口，支持免公网 WS Gateway 与 Ed25519 验签 Webhook。
   - **`wechat-ilink`（微信 iLink Bot）**：⚠️ 半官方/受限接口（HTTP/JSON 长轮询），必须显式配置 `"acknowledgeRisk": true` 才允许启用（fail-closed）；遇 `-14` 会话过期自动熔断停轮询并清理游标。
2. **多引擎与持久化会话**
   - 支持 `dsh`、`openai-compat`（独立轻量模式，零依赖外部路由器）以及本机 Coding Agent（`/engine` 切换 **Codex / WorkBuddy / Qoder** 并自动 `--resume` 续聊）。
   - 支持 Tobs 风格快速配对认主、Owner/非 Owner 权限分级与高危操作二次确认（`确认 #CODE`）。
3. **多模型自主讨论室（Room Engine）**
   - 支持异构模型轮询讨论、`shareFacts` 隐私隔离、`[CONSENSUS]` 提前收敛、人工 `@` 插话与共识安全写回。
4. **本地可视化控制面（默认 `http://127.0.0.1:3743`）**
   - 仅绑定 `127.0.0.1` 环回口，提供通道状态、配置热更新、微信扫码 SVG 与讨论室入口。
5. **出站脱敏与长输出折叠**
   - `shareFacts=false` 时自动遮蔽本机绝对路径与常见凭据，超过 1500 字自动折叠。

---

## 快速开始

```powershell
Copy-Item config.example.json config.json
$env:QQ_BOT_APP_ID = "<your_app_id>"
$env:QQ_BOT_CLIENT_SECRET = "<your_client_secret>"
npm start
```

启动后打开控制面：`http://127.0.0.1:3743/`。

> **隐私提示**：`config.json` 与 `state/` 已加入 `.gitignore`，请勿将个人密钥或运行态数据提交到 Git。

---

## 测试与类型检查

```powershell
npm test
npm run typecheck
```
