# 参考文档

## 🛠️ 项目架构

### 后端（stock-server）

- **PTY + WebSocket 会话服务**：[terminal/server.ts](../stock-server/terminal/server.ts)
  - `Bun.serve` 监听 `127.0.0.1:8015`（可用 `INVEST_TERMINAL_HOST`/`INVEST_TERMINAL_PORT` 修改）
  - 每个**会话**拥有一个 `Bun.Terminal`（PTY）和一个 CLI 进程；WebSocket 只是附着/分离，断开连接不会终止 CLI
  - 会话带输出缓冲区，重新附着时会先回放，再继续实时输出
  - 会话元数据与输出持久化到 SQLite（默认 `stock-server/data/terminal-sessions.db`），重启后仍在侧栏
  - 重新附着时优先用 CLI 的 `--resume` 恢复上下文；没有 CLI 会话文件时用同一 ID 新建
  - `GET /health` 返回 `{"ok":true}`
- **CLI 引擎**：`src/entrypoints/cli.tsx`，以**交互模式**运行
- **启动参数注入**：[terminal/wiring.ts](../stock-server/terminal/wiring.ts)
  - `.stock/agents`、`.stock/skills`、`.stock/commands` → `--append-system-prompt`
  - `.stock/mcp-configs/mcp-servers.json` → `--mcp-config`（绝对路径）
  - `.stock/hooks/hooks.json` → `--settings`（替换 `${STOCK_PLUGIN_ROOT}`）
  - `.env` 中的 `INVEST_*` 由 `compat/preload.ts` 映射为 `ANTHROPIC_*` / `STOCK_*`
  - `--dangerously-skip-permissions`（仅限本机可信环境）
- **扩展扫描**：[lib/catalog.ts](../stock-server/lib/catalog.ts)，每次新建终端连接时重新扫描 `.stock`

### 前端（stock-ui）

- **分析视图（默认）**：[transcript.component.ts](../stock-ui/src/app/transcript/transcript.component.ts)，把 CLI 会话转写（`~/.stock/projects/*/<id>.jsonl`）渲染成「用户提问 → 思考 → 工具调用（IN/OUT）→ 最终结论」的证据链，通过 SSE 实时更新；底部输入框经 WebSocket 写回 CLI 的 REPL；输入框旁可录音后由本机离线转写（见「离线语音输入」）。`AskUserQuestion` 与终端里的权限确认框都可以直接在分析视图里回答，也可一键切到原始终端处理
- **原始终端（顶栏切换）**：[terminal.component.ts](../stock-ui/src/app/terminal/terminal.component.ts)，基于 **xterm.js**，展示 CLI 的 Ink 界面原貌
- WebSocket 连接：`ws://127.0.0.1:8015/terminal/ws?session=<id>&cols=...&rows=...`（加 `&echo=0` 可跳过缓冲区回放）
- 左侧会话栏来自服务端 `GET /sessions`：新建、切换、删除、导出都对应真实 PTY 会话
- 切换会话会重连并回放该会话输出；未选中的会话继续在服务端运行
- 支持窗口自适应（FitAddon + ResizeObserver）、断线自动重连
- 原聊天页保留在 `/chat`，但其 HTTP/SSE 后端已随 `server/` 移除，仅作参考

## 🔌 终端协议

WebSocket 地址：

```text
ws://127.0.0.1:8015/terminal/ws?session=<会话ID>&cols=<列数>&rows=<行数>
```

客户端 → 服务端（JSON 文本帧）：

```json
{ "type": "input", "data": "..." }
{ "type": "resize", "cols": 120, "rows": 40 }
```

服务端 → 客户端：会话缓冲区回放 + 原始 ANSI 终端输出。非 JSON 文本帧会按原始输入处理。

WebSocket 必须带 `session=<id>`；未知或已删除的会话会以关闭码 `4404` / `4001` 结束，缺少会话 ID 返回 `4400`。

### HTTP 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 健康检查 |
| GET | `/sessions` | 会话列表（按最后活动时间倒序） |
| POST | `/sessions` | 新建会话并启动 CLI |
| PATCH | `/sessions/{id}` | 重命名会话（请求体 `{"title": "..."}`） |
| DELETE | `/sessions/{id}` | 删除会话并终止 CLI |
| DELETE | `/sessions` | 删除全部会话 |
| GET | `/sessions/{id}/output` | 导出该会话终端输出（纯文本） |
| GET | `/sessions/export` | 导出全部会话（Markdown） |
| GET | `/sessions/{id}/transcript` | 会话的完整结构化转写（轮次 / 思考 / 工具调用 / 结论） |
| GET | `/sessions/{id}/transcript/stream` | 同上，但以 SSE 推送，转写变化即下发 |
| GET | `/catalog` | 扩展清单：`.stock` 下的 agent / 技能 / 命令 / MCP / hook |
| GET | `/app/update` | Android App 最新更新元数据（versionCode / versionName / APK 地址，需配对令牌） |
| GET | `/speech/status` | 离线语音识别是否可用（模型与依赖检查） |
| POST | `/speech/transcribe` | 请求体为 16-bit 单声道 WAV，返回本地转写文本 `{"text": "..."}` |
| GET | `/agent/preferences` | 长期偏好列表 |
| POST | `/agent/preferences` | 新增偏好（`content`、`category`） |
| PATCH | `/agent/preferences/{id}` | 修改内容、分类或启用状态 |
| DELETE | `/agent/preferences/{id}` | 删除偏好 |
| GET | `/agent/scheduled-tasks` | 定时任务列表（含运行状态） |
| POST | `/agent/scheduled-tasks` | 新增定时任务（`title`、`prompt`、`time`=HH:MM、`enabled`） |
| PATCH | `/agent/scheduled-tasks/{id}` | 修改任务名称、提示词、时间或启用状态 |
| DELETE | `/agent/scheduled-tasks/{id}` | 删除定时任务 |
| POST | `/agent/scheduled-tasks/{id}/run` | 立即运行一次（异步执行） |
| GET | `/agent/scheduled-tasks/{id}/runs` | 最近运行记录 |

## 🧩 扩展（.stock）

仅扫描 `.stock`，不读取全局配置或仓库外的扩展目录。

- `.stock/agents/**/*.md`：Agent 定义；正文注入系统提示。
- `.stock/skills/**/SKILL.md`：技能定义；技能清单写入系统提示，模型按需用 `Read` 打开对应 `SKILL.md`。
- `.stock/commands/**/*.md`：斜杠命令定义；命令清单写入系统提示。
- `.stock/mcp-configs/mcp-servers.json`：MCP server 注册；通过 `--strict-mcp-config` 注入。内置两个本地 MCP：
  - `quant-tools`：纯本地确定性计算（代码标准化、技术指标、仓位/止损、估值、组合风险指标），不联网
  - `market-data`：复用现有技能脚本的行情与技术指标（`get_stock_data`）及 A 股市场全景快照（`get_market_brief`），需要联网
- `.stock/hooks/hooks.json`：Hook 定义；通过 `--settings` 注入。

技能与命令文件使用 YAML frontmatter：

```markdown
---
name: /stock-report
description: 生成单只股票的快速研究报告
argument-hint: <股票代码或公司名称>
arguments: [symbol]
when_to_use: 当用户希望一次获得行情、技术面和结论摘要时
agent: investment-analyst
skills: [stock-analysis]
mcp_server_ids: [quant-tools]
user-invocable: true
enabled: true
---

针对 $ARGUMENTS 生成结构化研究简报。
```

扩展在**每次新建终端连接时**重新扫描；修改文件后，刷新页面或点“重连”即可生效。

`.stock/skills` 与 `.stock/commands` 都会被 CLI 注册成真正的斜杠命令（`/stock-analysis`、`/stock-report` 等），结构化视图的输入框和原始终端里都能直接用。输入 `/` 会弹出补全菜单。

> ⚠️ CLI 通过 ripgrep 查找 `.stock/commands` 和 `.stock/agents`，而本仓库是源码快照，**没有内置 ripgrep 二进制**。因此 `terminal/wiring.ts` 会强制注入 `STOCK_USE_NATIVE_FILE_SEARCH=1`，让 CLI 改用 Node 原生文件遍历。去掉这个变量会导致命令和 agent **静默加载为 0**（技能不受影响，因为技能目录用的是另一套遍历逻辑）。

## ⚙️ 配置说明

首次配置时，将模板复制为 `stock-server/.env`：

```powershell
Copy-Item stock-server\.env.example stock-server\.env
```

`.env` 不纳入 Git，只提交 `.env.example`。主要配置项：

| 变量 | 说明 |
| --- | --- |
| `INVEST_ANTHROPIC_BASE_URL` | Anthropic Messages API 兼容端点 |
| `INVEST_ANTHROPIC_AUTH_TOKEN` / `INVEST_ANTHROPIC_API_KEY` | 访问凭据 |
| `INVEST_ANTHROPIC_MODEL` | 默认模型 |
| `INVEST_ANTHROPIC_DEFAULT_SONNET_MODEL` 等 | 模型映射 |
| `INVEST_STOCK_PROVIDER_MANAGED_BY_HOST=1` | 忽略全局 CLI 的模型路由配置 |
| `INVEST_TERMINAL_HOST` / `INVEST_TERMINAL_PORT` | 终端服务监听地址与端口（默认 `127.0.0.1:8015`；手机访问时设为 `0.0.0.0`） |
| `INVEST_TERMINAL_DB` | 终端会话 SQLite 路径（默认 `stock-server/data/terminal-sessions.db`） |
| `INVEST_TERMINAL_TOKEN` | 配对令牌；未设置时自动生成并保存到 `stock-server/data/terminal-token.txt` |
| `INVEST_TERMINAL_TOKEN_FILE` | 配对令牌文件路径（默认 `stock-server/data/terminal-token.txt`） |
| `INVEST_PUBLIC_URL` / `INVEST_PUBLIC_URL_FILE` | 外网 HTTPS 地址（或存放地址的文件，默认 `stock-server/data/public-url.txt`），用于在连接弹窗展示并供手机 App 外网连接 |
| `INVEST_SPEECH_MODEL` | 离线语音模型目录（默认 `stock-server/models/sense-voice-zh-en-ja-ko-yue-2024-07-17`，相对路径基于仓库根目录） |
| `INVEST_SPEECH_LANGUAGE` | SenseVoice 识别语言，默认 `auto`（可选 `zh`、`en` 等） |

技能脚本的 Python 依赖：

```bash
python -m venv .venv
.venv/Scripts/python -m pip install -r stock-server/requirements-skills.txt   # Windows
.venv/bin/python     -m pip install -r stock-server/requirements-skills.txt   # Linux / macOS
```

终端启动 CLI 时会把 `.venv` 放在子进程 `PATH` 最前面，技能脚本里的 `python` 会使用它。

## 📱 手机访问 / PWA

前端已支持移动端响应式布局、侧栏抽屉、服务器连接配置和 PWA manifest；后端可以直接托管构建后的前端（`stock-ui/dist/stock-ui/browser`）。

**步骤（同一局域网）**

1. 构建前端（生产模式）：

   ```bash
   cd stock-ui && npm run build
   ```

2. 启动后端或一键启动脚本（会提示选择访问方式）：

   ```bash
   cd ..
   bash stock-server/start_server.sh
   # 或者一键启动前后端：bash start_all.sh
   ```

   启动菜单支持：
   - `1` 仅电脑本机访问（`127.0.0.1`，最安全）
   - `2` 仅手机/局域网访问（绑定当前局域网 IP）
   - `3` 电脑和手机都可访问（`0.0.0.0`，默认）

   非交互场景可用环境变量跳过菜单：`INVEST_CONNECTION_MODE=local|lan|both`（也兼容旧的 `INVEST_TERMINAL_HOST=0.0.0.0`）。

3. 手机浏览器打开 `http://电脑IP:8015`（Windows/macOS/Linux 具体 IP 用手机与电脑同 Wi-Fi 互通即可；若同时启动了前端开发服务器，也可访问 `http://电脑IP:4200`）。
   - 电脑本机浏览器会自动读取配对令牌，无需手动配置。
   - 手机首次打开会弹出「服务器连接」：点击顶部「连接」，填入电脑局域网地址和配对令牌。
   - 配对令牌保存在 `stock-server/data/terminal-token.txt`，或在电脑浏览器顶部「连接」中查看/复制；也可用环境变量 `INVEST_TERMINAL_TOKEN` 固定。
   - 连接成功后可在浏览器菜单选择「添加到主屏幕 / 安装应用」。完整 PWA 安装（Service Worker）在非 localhost 环境需要 HTTPS；局域网 HTTP 可正常作为网页使用，远程访问建议走 Tailscale/VPN 或 HTTPS 反向代理。

**安全说明**

- 除 `/health` 和本机可访问的 `/auth/token` 外，所有 HTTP、SSE、WebSocket 接口都需要配对令牌（`Authorization: Bearer <token>`、`X-Auth-Token` 或 `?token=`）。
- 不要把 `INVEST_TERMINAL_HOST=0.0.0.0` 直接暴露到公网；CLI 使用 `--dangerously-skip-permissions`，只应在可信局域网或 VPN 内使用。

## 📁 目录结构

- `stock-server/`
  - `terminal/`：PTY + WebSocket 服务与 CLI 参数注入（含 `speech.ts`：Bun 进程内 SenseVoice 推理、首次使用自动下载模型）
  - `lib/`：`.stock` 扩展扫描（catalog / frontmatter）
  - `src/`：StockAssistant CLI 与分析引擎
  - `compat/`：运行时兼容层（环境变量映射、构建宏、原生包 stub）
  - `.env` / `.env.example`：模型配置
  - `start_server.*`：后端启动脚本
- `.stock/`：Agent、Skill、Command、Hook、MCP 扩展定义（仓库根目录，CLI 原生加载）
- `stock-ui/`
  - `src/app/stock-chat/`：主界面（分析视图 / 原始终端 / 移动端适配）
  - `src/app/terminal/`：xterm.js 终端组件
- `docs/`：Android 构建、工作流语法与本参考文档
- `start_all.*`：一键启动前后端
- `.tmp/`：本地临时文件（已忽略）

## ⏰ 定时任务

顶部横栏「定时任务」可创建每日任务：填写名称、每日运行时间（本机时区 `HH:MM`）和执行提示词即可。启用后，后端调度器会在每天该时间自动以 headless 模式（`--print --output-format json`）运行一次 CLI，把分析结果保存为一条新的会话（标题形如 `任务名称 · MM-DD`），可在左侧栏打开查看完整过程与结论，也可以在任务面板中「立即运行」或查看最近一次错误。

- 任务与运行记录保存在同一 SQLite 数据库（`scheduled_tasks` / `scheduled_task_runs` 表）。
- 后端未运行期间错过的任务，会在下次启动后补跑一次。
- 自动任务运行时会提示模型不要使用 `AskUserQuestion` 等待交互；单次运行默认超时 30 分钟，可用 `INVEST_TASK_TIMEOUT_MS` 调整。
- 自动任务使用当前长期偏好，并沿用 `.stock` 中的技能、命令、Agent 与 MCP 配置。
- 定时任务运行完成后可通过「定时任务 → 完成通知」或 `.env` 推送提醒（App 关闭时也能收到）：
  - Webhook（每行一个）：企业微信群机器人、钉钉机器人、飞书机器人、Server酱、ntfy、通用 JSON Webhook 自动识别格式
  - Telegram Bot Token + Chat ID
  - 相关环境变量：`INVEST_NOTIFY_WEBHOOKS`、`INVEST_NOTIFY_TELEGRAM_BOT_TOKEN`、`INVEST_NOTIFY_TELEGRAM_CHAT_ID`
  - 前端提供「保存通知设置」「发送测试通知」，后端接口：`GET/PATCH /agent/notifications/config`、`POST /agent/notifications/test`

## 🎤 离线语音输入

分析视图输入框右侧的「语音」按钮支持本地离线语音输入：点击开始录音（录满 60 秒自动结束），再次点击结束并转写，识别结果会追加到输入框，可编辑后再发送。浏览器只负责录音并编码为 16 kHz 单声道 WAV（几十 KB），POST 到本机 `/speech/transcribe`；音频和文本都不经过外网。

识别在 **Bun 后端进程内**完成：通过 `sherpa-onnx-node` 加载 **SenseVoice-Small** int8 ONNX 模型（C++ ONNX Runtime，Windows 预编译二进制），模型不会加载到浏览器里，也不需要 Python。模型在首次转写时才加载并常驻内存（首次约 1 秒，之后通常 0.2 秒左右）。依赖已写入 `stock-server/package.json`，`start_all.*` / `start_server.*` 检测到缺少 `sherpa-onnx-node` 时会自动执行 `bun install`。

**模型不进代码库**：`stock-server/models/` 已写入 `.gitignore`，克隆仓库时不包含模型文件。第一次点击「语音」并结束录音时，后端会自动下载所需模型（约 240 MB，来自 hf-mirror.com），按钮上实时显示下载进度，下载完成后自动转写并缓存；之后的所有识别都完全离线。下载中断时部分文件会保留在 `.part` 中，下次使用会自动重试。

模型默认位于 `stock-server/models/sense-voice-zh-en-ja-ko-yue-2024-07-17`（含 `model.int8.onnx`、`tokens.txt`），可用 `INVEST_SPEECH_MODEL` 覆盖。`GET /speech/status` 返回当前模型路径、是否需要下载及下载进度（`ready` / `needs_download` / `downloading` / `progress`）。

## 📝 说明与限制

- **终端等于命令执行权限**：服务只监听 `127.0.0.1`，不要暴露到公网；`--dangerously-skip-permissions` 会跳过权限确认。
- 一个服务端会话对应一个 CLI 进程；关闭页面只断开连接，会话保留，可从左侧栏重新进入。
- 会话元数据与终端输出持久化到 SQLite；重启后端后会话仍在侧栏。CLI 进程本身不会跨重启存活，重新进入时会重建进程，并在 CLI 会话文件存在时用 `--resume` 恢复上下文。
- `.stock` 的斜杠命令不会注册为 CLI 原生命令；技能通过系统提示 + 按需读取 `SKILL.md` 生效。
- `.stock` 中的技能脚本使用仓库根目录的 `.venv`（终端会把 `.venv` 加入 CLI 子进程 `PATH`）；`quant_tools_server.py` 为纯标准库实现，`market_data_server.py` 复用技能脚本的行情依赖并需要联网。
- 分析引擎需要一个兼容 Anthropic Messages API 的端点；模型是否输出 `thinking` 取决于模型本身。
- 长期偏好在会话创建（CLI 启动）时注入系统提示词；修改偏好后，已运行的会话需新建会话才会应用。
- 后台任务（后台 Bash、后台 Agent、Dream 等）、`Monitor` 流式监控与简化版 `Workflow` 工作流默认启用；后端启动 CLI 时会忽略外部 `STOCK_DISABLE_BACKGROUND_TASKS` 设置。可用 `CC_FEATURE_MONITOR_TOOL=0` / `CC_FEATURE_WORKFLOW_SCRIPTS=0` 单独关闭对应特性。
- 定时任务由后端进程内的调度器执行，后端需保持运行；任务以 headless 模式运行，不占用常驻终端会话。
- 原聊天页 `/chat` 的 `/agent/chat/*` 等接口已随 `server/` 删除，页面仅作历史参考；当前仅保留 `/agent/preferences` 用于长期偏好管理。
